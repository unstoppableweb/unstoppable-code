import { enqueueEmail, type EmailRecipient } from '../email/email-service';

export interface BillingEmailOwnerContext {
  ownerType: 'personal' | 'organization';
  organizationName: string | null;
  billingUrl: string | null;
}

export interface TopUpReceiptEmailData {
  amountUsd: number;
  paymentIntentId: string;
  ownerContext: BillingEmailOwnerContext;
}

export interface TopUpFailedEmailData {
  amountUsd: number;
  paymentIntentId: string;
  reason: string | null;
  ownerContext: BillingEmailOwnerContext;
}

export interface AutoTopUpDisabledEmailData {
  reason: 'card_declined' | 'no_saved_card';
  paymentIntentId: string | null;
  transitionId: string;
  ownerContext: BillingEmailOwnerContext;
}

export interface BillingEmailTemplates {
  'top-up-receipt': TopUpReceiptEmailData;
  'auto-top-up-receipt': TopUpReceiptEmailData;
  'top-up-failed': TopUpFailedEmailData;
  'auto-top-up-disabled': AutoTopUpDisabledEmailData | { reason: 'chargeback' };
  'credits-expired': {
    creditsExpired: number;
    expiryCutoff: string;
  };
  'credits-expiring-soon': {
    creditLotExternalId: string;
    creditsRemaining: number;
    expiresAt: string;
  };
  'payment-method-removed': {
    paymentMethodId: string;
    cardBrand: string | null;
    cardLast4: string | null;
  };
  'refund-processed': {
    amountUsd: number;
    paymentIntentId: string;
    creditsClawedBack: number | null;
    isDispute: boolean;
  };
  'refund-needs-review': {
    paymentIntentId: string;
    reason: string;
  };
}

export function enqueueBillingEmail<K extends keyof BillingEmailTemplates>(
  template: K,
  to: EmailRecipient[],
  data: BillingEmailTemplates[K],
): void {
  if (to.length === 0) {
    return;
  }
  enqueueEmail({ template, to, data });
}
