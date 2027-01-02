export type EntitlementSource = 'trial' | 'subscription' | 'org_seat' | 'none';

export type BillingPresentation =
  | {
      plan: { key: string; displayName: string };
      owner: { type: 'user' };
      lifecycle: 'trial' | 'paid';
      trialEndsAt: string | null;
      action: 'subscribe' | 'manage';
    }
  | {
      plan: { key: string; displayName: string };
      owner: { type: 'organization'; id: string; name: string };
      lifecycle: 'trial' | 'paid';
      trialEndsAt: string | null;
      action: 'subscribe' | 'manage' | 'view';
    };

export type BillingTopUpPaymentStatus =
  | 'requires_payment_method'
  | 'requires_confirmation'
  | 'requires_action'
  | 'processing'
  | 'requires_capture'
  | 'canceled'
  | 'succeeded';
export interface BillingTopUpResponse {
  paymentIntentId: string;
  status: BillingTopUpPaymentStatus;
  billingAccountId: string;
  totalChargeUsd: number;
  creditsAvailable?: boolean;
  clientSecret?: string;
}
