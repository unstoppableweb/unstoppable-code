import type {
  BillingPaymentMethodSummary,
  BillingTopUpResponse,
  ModelLibraryUnlockSource,
} from '@canopy/protocol/billing';
import type {
  SettingsPaymentHandoffAvailability,
  SettingsPaymentHandoffRequest,
  SettingsPaymentHandoffResult,
} from '@canopy/protocol/settings/payment-handoff';

export interface BillingClient {
  createSetupIntent(input?: {
    orgId?: string;
  }): Promise<{ clientSecret: string }>;
  confirmPaymentMethod(
    setupIntentId: string,
    input?: { orgId?: string },
  ): Promise<BillingPaymentMethodSummary>;
  topUp(input: {
    amountUsd: number;
    requestId: string;
    source?: ModelLibraryUnlockSource;
    orgId?: string;
  }): Promise<BillingTopUpResponse>;
  getFeePercent(): Promise<number>;
}

export interface CreditsHandoffRequest extends SettingsPaymentHandoffRequest {
  readonly accountId?: string;
}

export interface CreditsHandoffClient {
  open(request: CreditsHandoffRequest): Promise<SettingsPaymentHandoffResult>;
  availability(request?: {
    readonly accountId?: string;
  }): Promise<SettingsPaymentHandoffAvailability>;
}
