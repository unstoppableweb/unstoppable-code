import type { WebBrandRuntime } from '@canopy/protocol/brand';

/**
 * Public canonical origin for the support silo: the brand's
 * `web.marketing.canonicalOrigin` (CAN-7958), else the request origin.
 *
 * This is intentionally independent from `CANOPY_WEB_BLOG_CANONICAL_ORIGIN`:
 * support stays on the brand's marketing apex even in environments whose blog
 * origin differs. The silo is served only on a marketing brand, so the request
 * origin applies to a pack that declares no canonical origin.
 */
export function supportCanonicalOrigin(
  brand: WebBrandRuntime,
  requestOrigin: URL,
): string {
  return brand.web.marketing?.canonicalOrigin ?? requestOrigin.origin;
}

/**
 * Inbox the help center points visitors at once the articles have not
 * answered their question: the brand's `web.supportEmail` (CAN-7958). Null
 * when the pack declares none, and the help center then omits the contact
 * call to action.
 */
export function supportContactEmail(brand: WebBrandRuntime): string | null {
  return brand.web.supportEmail ?? null;
}
