export interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
  publishableKey: string;
}

export function getStripeConfig(): StripeConfig | null {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const publishableKey = process.env.STRIPE_PUBLISHABLE_KEY;
  if (!secretKey || !webhookSecret || !publishableKey) {
    return null;
  }
  return { secretKey, webhookSecret, publishableKey };
}

export function isStripeConfigured(): boolean {
  return getStripeConfig() !== null;
}

export function getBillingCronSecret(): string | null {
  const secret = process.env.CANOPY_BILLING_CRON_SECRET?.trim();
  return secret ? secret : null;
}

export function getExternalBillingApiKey(): string | null {
  const key = process.env.AI_CREDITS_MANAGEMENT_API_KEY?.trim();
  return key ? key : null;
}

export function isCreditExpiryDisabled(): boolean {
  return process.env.CANOPY_BILLING_CREDIT_EXPIRY_DISABLED?.trim() === 'true';
}

export function isSandboxSettlementDisabled(): boolean {
  return (
    process.env.CANOPY_BILLING_SANDBOX_SETTLEMENT_DISABLED?.trim() === 'true'
  );
}

export function billingEnv(): string {
  return (
    process.env.LOGGER_ENV?.trim() ||
    process.env.NODE_ENV?.trim() ||
    'development'
  );
}
