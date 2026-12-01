// ---------------------------------------------------------------------------
// Stripe billing runtime config (CAN-1020).
//
// Minimal typed accessor for the three Stripe runtime values wired by T2:
// `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (GSM secrets mounted via the
// secretProviderClass + docker/database-url.mjs file→env map) and
// `STRIPE_PUBLISHABLE_KEY` (non-secret, threaded via Helm extraEnv and read at
// runtime — deliberately NOT `NEXT_PUBLIC_` prefixed, to avoid Next.js
// build-time inlining on our once-per-release image).
//
// All three are OPTIONAL at boot: they are intentionally NOT in the boot
// check's required set, so a pod without them still boots. Mirrors the
// `github/app-client.ts` `readAppConfig()` / `isGitHubAppConfigured()` pattern
// (returns `null` when unconfigured) rather than the `gcs-config.ts` fail-fast,
// because the billing feature is flag-gated later (CAN-1022/T3) and inert until
// configured.
//
// This is the single accessor T3 will consume. The SDK singleton
// (`lib/billing/stripe.ts`) is intentionally NOT created here — that name is
// reserved for T3.
// ---------------------------------------------------------------------------

/** Fully-configured Stripe runtime values. */
export interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
  publishableKey: string;
}

/**
 * Read the Stripe runtime config from the environment. Returns `null` when any
 * of the three values is missing/blank, so callers treat billing as unconfigured
 * (inert) rather than crashing.
 */
export function getStripeConfig(): StripeConfig | null {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const publishableKey = process.env.STRIPE_PUBLISHABLE_KEY;
  if (!secretKey || !webhookSecret || !publishableKey) {
    return null;
  }
  return { secretKey, webhookSecret, publishableKey };
}

/**
 * Whether the runtime is configured with the full set of Stripe values. When
 * false, billing code paths must no-op / degrade rather than throw.
 */
export function isStripeConfigured(): boolean {
  return getStripeConfig() !== null;
}

/**
 * Shared secret authenticating the internal billing CronJobs (for example
 * `/api/internal/billing/run-credit-expiry`) (`CANOPY_BILLING_CRON_SECRET`, a GSM
 * secret mounted via the secretProviderClass + docker/database-url.mjs
 * file→env map). OPTIONAL at boot like the Stripe values above: unset/blank →
 * `null`. When null, the internal route does not 503 — it falls through to the
 * admin-CSK auth path (`authorizeBillingCronRequest`), returning 401 for an
 * unauthenticated/non-admin caller or 200 for a valid ADMIN `csk_` key, so a
 * pod without the secret still boots and an admin can still trigger the sweep.
 */
export function getBillingCronSecret(): string | null {
  const secret = process.env.CANOPY_BILLING_CRON_SECRET?.trim();
  return secret ? secret : null;
}

/**
 * Shared secret authenticating an external service (ECW) to the inbound
 * external billing API (`/api/external/billing/**`, CAN-1541).
 *
 * Per the CAN-1538 decision this **reuses** the existing
 * `AI_CREDITS_MANAGEMENT_API_KEY` secret rather than minting a new dedicated
 * credential: that secret is already fully wired (`.env.example`, `prepare-dev`
 * seeding, `docker/database-url.mjs` file→env map, `docker/start.mjs`
 * required-at-boot, Helm `secretProviderClass`, and infra IAM per CAN-787), so
 * reuse needs zero Helm/cloudbuild/infrastructure changes. A future migration to
 * a dedicated key is a one-line env swap here.
 *
 * This centralizes the *inbound* read so the inbound service-auth layer stays
 * mockable (mirrors `getBillingCronSecret`). Returns `null` when unset/blank so
 * the inbound auth layer fails closed.
 */
export function getExternalBillingApiKey(): string | null {
  const key = process.env.AI_CREDITS_MANAGEMENT_API_KEY?.trim();
  return key ? key : null;
}

/**
 * Env kill-switch for the age-based purchased-credit expiry sweeper
 * (`CANOPY_BILLING_CREDIT_EXPIRY_DISABLED=true`, non-secret, per-env Helm
 * `extraEnv`). Deliberately env-based rather than LaunchDarkly, because ledger
 * expiry is money-adjacent state movement that must not silently stop (or
 * start) with LD availability. The sweep uses the shared
 * `CANOPY_BILLING_CRON_SECRET` cron auth.
 */
export function isCreditExpiryDisabled(): boolean {
  return process.env.CANOPY_BILLING_CREDIT_EXPIRY_DISABLED?.trim() === 'true';
}

/** Emergency kill-switch for cloud workspace sandbox settlement. */
export function isSandboxSettlementDisabled(): boolean {
  return (
    process.env.CANOPY_BILLING_SANDBOX_SETTLEMENT_DISABLED?.trim() === 'true'
  );
}

/**
 * The deploy environment label recorded on Stripe Customer metadata (`env`), so
 * dashboard/records can tell which environment created a customer. Mirrors the
 * inline `LOGGER_ENV || NODE_ENV || 'development'` pattern used in
 * `logger.ts` / `datadog.ts`.
 */
export function billingEnv(): string {
  return (
    process.env.LOGGER_ENV?.trim() ||
    process.env.NODE_ENV?.trim() ||
    'development'
  );
}
