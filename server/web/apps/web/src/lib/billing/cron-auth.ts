import { createHash, timingSafeEqual } from 'node:crypto';
import { getBillingCronSecret } from '@/lib/billing/config';
import { getCurrentCanopyApiUser, isAdmin } from '@/lib/canopy-api-auth';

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
