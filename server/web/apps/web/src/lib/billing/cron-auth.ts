// ---------------------------------------------------------------------------
// Auth for the internal billing endpoints (e.g.
// `POST /api/internal/billing/run-credit-expiry`).
//
// Two callers are accepted, both presenting `Authorization: Bearer <token>`:
//
//   1. The unattended internal CronJobs, with the shared
//      `CANOPY_BILLING_CRON_SECRET`. A dedicated single-purpose secret (rather
//      than a service-account API key) keeps the automated internal cron jobs
//      scoped to their narrow route family and rotatable via a GSM version bump.
//   2. A human admin triggering the sweep manually, with their own `csk_` API
//      key belonging to a `UserRole.ADMIN` user. This grants no new privilege:
//      an ADMIN can already mutate billing through `/api/admin/billing/*`, so
//      letting them also kick an internal sweep is strictly a subset of that.
//
// The admin path deliberately does NOT reuse `requireBillingAdmin`: that gate
// resolves the `canopy-billing-enabled` LaunchDarkly flag (and 404s while
// billing is dark) and also accepts browser sessions with a 2FA gate. This
// endpoint is money movement, intentionally decoupled from LD availability (see
// the route comment), and its manual callers are API clients, not cookie
// sessions — so it stays CSK-only and flag-independent, using the lower-level
// `getCurrentCanopyApiUser` + `isAdmin` primitive.
//
// The cron secret is checked first so the high-frequency automated path never
// touches the database. Both sides of that comparison are SHA-256 hashed before
// `timingSafeEqual` so the equal-length precondition always holds without
// leaking the secret's length (same technique as `two-factor-session.ts` /
// `teams/github-connection-service.ts`).
// ---------------------------------------------------------------------------

import { createHash, timingSafeEqual } from 'node:crypto';
import { getBillingCronSecret } from '@/lib/billing/config';
import { getCurrentCanopyApiUser, isAdmin } from '@/lib/canopy-api-auth';

/**
 * Whether `authorizationHeader` is a `Bearer <token>` header whose token
 * matches `secret` (constant-time). Missing header / non-Bearer scheme /
 * mismatch all return false.
 */
export function verifyCronAuthorization(
  authorizationHeader: string | null,
  secret: string,
): boolean {
  const match = /^Bearer\s+(.+)$/.exec(authorizationHeader ?? '');
  if (!match) {
    return false;
  }
  const presented = createHash('sha256').update(match[1]).digest();
  const expected = createHash('sha256').update(secret).digest();
  return timingSafeEqual(presented, expected);
}

export type BillingCronAuthResult =
  | { ok: true; via: 'cron' }
  | { ok: true; via: 'admin'; adminExternalId: string }
  | { ok: false; status: 401 | 403; error: string };

/**
 * Authorize a request to an internal billing endpoint as either the CronJob
 * (shared `CANOPY_BILLING_CRON_SECRET`) or an ADMIN user's `csk_` API key.
 *
 * Order: the shared secret is tried first so the automated CronJob path never
 * hits the DB. Any bearer that is not the secret falls through to the admin CSK
 * lookup. A valid-but-non-admin CSK is a hard 403; anything else is a 401.
 */
export async function authorizeBillingCronRequest(
  request: Request,
): Promise<BillingCronAuthResult> {
  const secret = getBillingCronSecret();
  if (
    secret &&
    verifyCronAuthorization(request.headers.get('authorization'), secret)
  ) {
    return { ok: true, via: 'cron' };
  }

  const apiUser = await getCurrentCanopyApiUser(request);
  if (apiUser.ok) {
    if (!isAdmin(apiUser.user)) {
      return { ok: false, status: 403, error: 'Admin role required' };
    }
    return { ok: true, via: 'admin', adminExternalId: apiUser.user.externalId };
  }

  return { ok: false, status: 401, error: 'unauthorized' };
}
