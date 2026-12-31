import Stripe from 'stripe';

import { getStripeConfig } from './config';

type StripeApiVersion = NonNullable<
  NonNullable<ConstructorParameters<typeof Stripe>[1]>['apiVersion']
>;
const STRIPE_API_VERSION: StripeApiVersion = '2026-06-24.dahlia';

let cachedClient: Stripe | null = null;

export function getStripeClient(): Stripe | null {
  if (cachedClient) {
    return cachedClient;
  }
  const config = getStripeConfig();
  if (!config) {
    return null;
  }
  cachedClient = new Stripe(config.secretKey, {
    apiVersion: STRIPE_API_VERSION,
  });
  return cachedClient;
}

export function resetStripeClientForTests(): void {
  cachedClient = null;
}
