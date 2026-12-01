// ---------------------------------------------------------------------------
// Billing admin auth gate (CAN-1029 / T14).
//
// The namespace-wide ADMIN/API-key/session/2FA checks live in `requireAdmin`.
// This wrapper adds only billing's feature-flag evaluation so
// `requireBillingAdminApi` can continue hiding the surface with a 404 while
// billing is dark.
// ---------------------------------------------------------------------------

import { requireAdmin } from '@/lib/admin/require-admin';
import {
  isCanopyBillingEnabledForApiUser,
  isCanopyBillingEnabledForBrowserUser,
} from '@/lib/feature-flags/billing';

export interface BillingAdminPrincipal {
  id: number;
  externalId: string;
  email: string;
  role: 'ADMIN';
  via: 'csk' | 'session';
}

export type RequireBillingAdminResult =
  | { ok: true; principal: BillingAdminPrincipal; billingEnabled: boolean }
  | { ok: false; status: 401 | 403; error: string };

export async function requireBillingAdmin(
  request: Request,
): Promise<RequireBillingAdminResult> {
  const auth = await requireAdmin(request);
  if (!auth.ok) return auth;

  const { principal } = auth;
  const billingEnabled =
    principal.via === 'csk'
      ? await isCanopyBillingEnabledForApiUser(principal.resourceUser)
      : await isCanopyBillingEnabledForBrowserUser(principal.resourceUser);

  return {
    ok: true,
    billingEnabled,
    principal: {
      id: principal.id,
      externalId: principal.externalId,
      email: principal.email,
      role: 'ADMIN',
      via: principal.via,
    },
  };
}
