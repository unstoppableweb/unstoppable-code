import type { ModelLibraryAccess } from '@canopy/protocol/models';

import type { BrowserFeatureFlagUser } from '../feature-flags/context';
import { isCanopyBillingEnabledForBrowserUser } from '../feature-flags/billing';
import { getUserBillingChromeSummary } from './billing-summary-service';
import { logger } from '../logger';

/**
 * Minimal, request-scoped billing state threaded through `AppShell` to the
 * sidebar account menu's AI Credits row. Resolved once server-side (see
 * {@link resolveBillingChrome}) and consumed by client chrome as a plain prop,
 * avoiding a client-fetch flash. Its presence means billing is on for this
 * viewer.
 */
export interface BillingChrome {
  /** Whether a default payment method is on file. */
  hasPaymentMethod: boolean;
  /**
   * Personal wallet's purchase-gate state for balance labels. Unknown or
   * unavailable access preserves the plain label. This describes access, not
   * the wallet's funding sources, and never authorizes work.
   */
  modelLibrary?: ModelLibraryAccess;
}

/**
 * User shape required to resolve billing chrome. Satisfies the billing
 * feature-flag context ({@link BrowserFeatureFlagUser}, which needs `email` and
 * the org membership ids), carries the non-null `externalId` the lightweight
 * chrome summary reads, and the account `status` gate. `id` is retained so the
 * `CurrentAccountUser` returned by `getFreshSessionUser` stays assignable to
 * this without a projection at the call sites.
 */
export type BillingChromeUser = BrowserFeatureFlagUser & {
  id: number;
  externalId: string;
  status: string;
};

/**
 * Resolve the app-wide billing chrome for a request.
 *
 * Returns `null` (no AI Credits row) unless the `canopy-billing-enabled` flag
 * is on **and** the user is `ACTIVE`. Keeping the flag + status gate inside
 * this helper means each render site can call it unconditionally and get the
 * right no-op when billing is off.
 *
 * Because this runs during page/layout rendering on effectively every
 * authenticated route, a transient billing/DB failure must NOT turn into a
 * request error — it degrades to `null` and is logged, so the rest of the app
 * still renders.
 */
export async function resolveBillingChrome(
  user: BillingChromeUser,
): Promise<BillingChrome | null> {
  if (user.status !== 'ACTIVE') {
    return null;
  }

  const billingEnabled = await isCanopyBillingEnabledForBrowserUser(user);
  if (!billingEnabled) {
    return null;
  }

  try {
    const summary = await getUserBillingChromeSummary(
      { externalId: user.externalId },
      undefined,
      { optionalModelLibrary: true },
    );
    return {
      hasPaymentMethod: summary.hasPaymentMethod,
      ...(summary.modelLibrary === undefined
        ? {}
        : { modelLibrary: summary.modelLibrary }),
    };
  } catch (error) {
    // Degrade to no chrome rather than failing the whole page render.
    logger.error('Failed to resolve billing chrome', {
      externalId: user.externalId,
      error,
    });
    return null;
  }
}
