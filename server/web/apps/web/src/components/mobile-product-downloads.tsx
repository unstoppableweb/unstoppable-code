import type { JSX } from 'react';
import {
  MobileAppQrPromo,
  type MobileAppQrLink,
} from '@canopy/ui-shared/components/MobileAppQrPromo';

/**
 * Reuse the desktop's QR/badge presentation with the request brand's listings.
 * `links` arrive already encoded (`encodeStoreQrLinks`) so the tiles are part
 * of the server HTML; a link without `qrSrc` keeps only its store badge.
 */
export function MobileProductDownloads({
  brandDisplayName,
  links,
}: {
  brandDisplayName: string;
  links: readonly MobileAppQrLink[];
}): JSX.Element | null {
  if (links.length === 0) return null;
  return (
    <div
      className="pt-6 flex w-full flex-wrap justify-center gap-4"
      data-testid="mobile-product-downloads"
    >
      {/* Official store badges identify each platform without redundant titles.
          Empty copy is hidden by the marketing host's p:empty rule;
          its tile selector also controls the outline and mobile breakpoint. */}
      {links.map((link) => (
        <MobileAppQrPromo
          key={link.store}
          brandDisplayName={brandDisplayName}
          links={[link]}
          activation={{ kind: 'anchor' }}
          heading=""
          description=""
        />
      ))}
    </div>
  );
}
