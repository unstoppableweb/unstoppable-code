import type { JSX } from 'react';
import {
  MobileAppQrPromo,
  type MobileAppQrLink,
} from '@canopy/ui-shared/components/MobileAppQrPromo';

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
