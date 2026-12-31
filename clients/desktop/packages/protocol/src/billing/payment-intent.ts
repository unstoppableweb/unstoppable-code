import { isBillingRequestId, isBillingWebReturnPath } from './top-up-intent';

export type SettingsPaymentOwner =
  | { readonly kind: 'personal' }
  | { readonly kind: 'organization'; readonly organizationId: string };

export const BILLING_PAYMENT_MODALS = [
  'payment-method',
  'auto-top-up',
] as const;

export type BillingPaymentModal = (typeof BILLING_PAYMENT_MODALS)[number];

export type BillingPaymentModalIntent =
  | { modal: 'payment-method'; requestId: string }
  | { modal: 'auto-top-up'; requestId: string };

export const BILLING_PAYMENT_MODAL_PARAM = 'paymentModal';
export const BILLING_PAYMENT_REQUEST_ID_PARAM = 'paymentRequestId';
const PLAN_PARAM = 'plan';
const TOP_UP_PARAM = 'topUp';

export const BILLING_PAYMENT_MODAL_INTENT_PARAMS: readonly string[] = [
  BILLING_PAYMENT_MODAL_PARAM,
  BILLING_PAYMENT_REQUEST_ID_PARAM,
  PLAN_PARAM,
];

export function isBillingPaymentModal(
  value: unknown,
): value is BillingPaymentModal {
  return BILLING_PAYMENT_MODALS.some((modal) => modal === value);
}

export function parseBillingPaymentModalIntent(
  params: URLSearchParams,
): BillingPaymentModalIntent | null {
  if (
    [BILLING_PAYMENT_MODAL_PARAM, BILLING_PAYMENT_REQUEST_ID_PARAM, PLAN_PARAM]
      .map((key) => params.getAll(key).length)
      .some((count) => count > 1)
  )
    return null;
  const modal = params.get(BILLING_PAYMENT_MODAL_PARAM);
  if (modal === null || !isBillingPaymentModal(modal)) return null;
  if (params.has(TOP_UP_PARAM)) return null;
  const requestId = params.get(BILLING_PAYMENT_REQUEST_ID_PARAM);
  if (!isBillingRequestId(requestId)) return null;
  if (params.has(PLAN_PARAM)) return null;
  return { modal, requestId };
}

export function buildBillingPaymentModalIntentPath(
  billingPath: string,
  intent: BillingPaymentModalIntent,
): string {
  if (!isBillingWebReturnPath(billingPath))
    throw new Error('Invalid billing path');
  const url = new URL(billingPath, 'https://billing.invalid');
  url.searchParams.delete(BILLING_PAYMENT_MODAL_PARAM);
  url.searchParams.delete(BILLING_PAYMENT_REQUEST_ID_PARAM);
  url.searchParams.set(BILLING_PAYMENT_MODAL_PARAM, intent.modal);
  url.searchParams.set(BILLING_PAYMENT_REQUEST_ID_PARAM, intent.requestId);
  const parsed = parseBillingPaymentModalIntent(url.searchParams);
  if (
    parsed === null ||
    parsed.modal !== intent.modal ||
    parsed.requestId !== intent.requestId
  )
    throw new Error('Invalid payment modal intent');
  return url.pathname + url.search + url.hash;
}

export function stripBillingPaymentModalIntentParams(href: string): string {
  const url = new URL(href, 'https://billing.invalid');
  for (const key of BILLING_PAYMENT_MODAL_INTENT_PARAMS)
    url.searchParams.delete(key);
  return url.pathname + url.search + url.hash;
}
