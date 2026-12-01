// ---------------------------------------------------------------------------
// Billing page paths shared by every server-side email that links to billing.
//
// SERVER-ONLY by convention (pure, but only emails build these links).
// ---------------------------------------------------------------------------

/** The signed-in user's personal billing page. */
export const PERSONAL_BILLING_PATH = '/account/billing';

/**
 * An organization's billing surface.
 *
 * `?tab=billing` on org settings, not `/organization/<id>/billing`: that bare
 * route was deleted when billing moved into the settings tabs, so linking it
 * would 404.
 */
export function organizationBillingPath(
  organizationExternalId: string,
): string {
  return `/organization/${encodeURIComponent(organizationExternalId)}/settings?tab=billing`;
}

/**
 * The absolute public app origin email links are built on (`BETTER_AUTH_URL`,
 * trailing slash removed), or `null` when it is not configured.
 */
export function publicAppBaseUrl(): string | null {
  const value = process.env.BETTER_AUTH_URL?.trim();
  return value ? value.replace(/\/$/, '') : null;
}
