import type { WebBrandRuntime } from '@canopy/protocol/brand';

export function supportCanonicalOrigin(
  brand: WebBrandRuntime,
  requestOrigin: URL,
): string {
  return brand.web.marketing?.canonicalOrigin ?? requestOrigin.origin;
}

export function supportContactEmail(brand: WebBrandRuntime): string | null {
  return brand.web.supportEmail ?? null;
}
