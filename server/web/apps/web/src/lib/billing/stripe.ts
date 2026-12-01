// ---------------------------------------------------------------------------
// Stripe server SDK singleton (CAN-1022 / T3).
//
// Turns the runtime config from `./config` into a usable server-side `Stripe`
// client. Mirrors the `github/app-client.ts` `readAppConfig()` pattern:
// returns `null` when unconfigured (never throws), so billing surfaces are
// simply absent when the three Stripe env vars are not provisioned.
//
// SERVER-ONLY: this module reads `STRIPE_SECRET_KEY` (via `getStripeConfig()`)
// and constructs a secret-key client. It must never be imported from a
// `'use client'` file — doing so would leak the secret key into the browser
// bundle. Client code reads only the publishable key (delivered via the
// server → client context provider) and uses the separate `stripe-browser.ts`
// helper.
// ---------------------------------------------------------------------------

import Stripe from 'stripe';

import { getStripeConfig } from './config';

// Pin the Stripe API version to the literal shipped by the installed `stripe`
// package (`node_modules/stripe/cjs/apiVersion.d.ts`). The type is derived from
// the SDK's own constructor config (equivalent to the SDK's `LatestApiVersion`)
// with no cast, so a future SDK bump that changes the literal fails typecheck
// until this constant is updated deliberately.
type StripeApiVersion = NonNullable<
  NonNullable<ConstructorParameters<typeof Stripe>[1]>['apiVersion']
>;
const STRIPE_API_VERSION: StripeApiVersion = '2026-06-24.dahlia';

let cachedClient: Stripe | null = null;

/**
 * Return a memoized server-side Stripe client, or `null` when Stripe is not
 * configured. Never throws when unconfigured (matches `getStripeConfig()`).
 */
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

/** Reset the in-memory Stripe client cache (test seam). */
export function resetStripeClientForTests(): void {
  cachedClient = null;
}
