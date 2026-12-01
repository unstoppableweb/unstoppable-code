// ---------------------------------------------------------------------------
// Internal credit-expiry-sweep trigger (CAN-1224).
//
// POST /api/internal/billing/run-credit-expiry
//   Authorization: Bearer <CANOPY_BILLING_CRON_SECRET | admin csk_ API key>
//   Body (optional JSON): { batchSize?, budgetMs?, dryRun? }
//
// Invoked by the daily credit-expiry scheduled job (paging shell: POST →
// re-POST while `hasMore` to drain the backlog), and callable manually by
// an ADMIN user with their own `csk_` API key (staging verification / one-off
// runs). Thin transport adapter over `runCreditExpirySweep`
// (`lib/billing/credit-expiry-service.ts`) per the service-layer standard.
//
// Gate order:
//   1. auth (shared cron secret OR admin CSK) → 401/403 on failure
//   2. kill-switch (`CANOPY_BILLING_CREDIT_EXPIRY_DISABLED=true`) → 503
//
// Reuses the renewal cron's `CANOPY_BILLING_CRON_SECRET` (no new secret). Unlike
// the renewal route this does NOT gate on `getStripeClient()`: expiry moves no
// Stripe money — it only writes negative EXPIRATION ledger rows. Deliberately
// NOT gated on the `canopy-billing-enabled` LaunchDarkly flag: like the renewal
// sweep, this is ledger state movement, not a UI surface, and must not silently
// stop (or start) with LD availability. The env kill-switch is the operational
// off-switch.
// ---------------------------------------------------------------------------

import { isCreditExpiryDisabled } from '@/lib/billing/config';
import {
  runCreditExpirySweep,
  type CreditExpirySweepOptions,
} from '@/lib/billing/credit-expiry-service';
import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// Advisory only in this app's self-hosted standalone runtime (`maxDuration` is
// enforced by Vercel, not `next start`). The real ceilings are layered in the
// Helm chart: sweep budgetMs (240s) < curl --max-time (300s) < CronJob
// activeDeadlineSeconds (600s). Kept for documentation and portability.
export const maxDuration = 300;

const log = loggerFor('billing/run-credit-expiry');

const MAX_BATCH_SIZE = 100;
const MAX_BUDGET_MS = 270_000;

/** Clamp an optional positive-integer body field into [1, max]. */
function clampedInteger(value: unknown, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }
  const truncated = Math.trunc(value);
  if (truncated < 1) {
    return undefined;
  }
  return Math.min(truncated, max);
}

/** Parse the optional JSON body; absent/malformed bodies mean defaults. */
async function parseSweepOptions(
  request: Request,
): Promise<CreditExpirySweepOptions> {
  let body: unknown = null;
  try {
    const text = await request.text();
    body = text ? JSON.parse(text) : null;
  } catch {
    return {};
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return {};
  }
  const record: Record<string, unknown> = { ...body };
  return {
    batchSize: clampedInteger(record.batchSize, MAX_BATCH_SIZE),
    budgetMs: clampedInteger(record.budgetMs, MAX_BUDGET_MS),
    dryRun: record.dryRun === true,
  };
}

export const POST = internalRoute(
  'billing/run-credit-expiry',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) {
      return jsonError(auth.status, auth.error);
    }
    if (isCreditExpiryDisabled()) {
      return jsonError(503, 'credit expiry disabled');
    }

    if (auth.via === 'admin') {
      log.info('credit expiry sweep triggered manually by admin', {
        adminExternalId: auth.adminExternalId,
      });
    }

    const options = await parseSweepOptions(request);
    try {
      return Response.json(await runCreditExpirySweep(options));
    } catch (error) {
      log.error('credit expiry sweep failed', {
        error,
      });
      return jsonError(500, 'credit expiry sweep failed');
    }
  },
);
