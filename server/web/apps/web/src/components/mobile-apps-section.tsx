import type { JSX } from 'react';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import type { BrandWebMobileApps } from '@canopy/protocol/brand';
import { MobileAppPromo } from '@canopy/ui-shared/components/MobileAppPromo';
import { mobileStoreLinksFor } from '@/lib/mobile/store-links';

interface MobileAppsSectionProps {
  brandDisplayName: string;
  mobileApps: BrandWebMobileApps;
  heading?: string;
  description?: string;
}

/**
 * Overrides the shared default description, which lists what the mobile app
 * lets you do without saying what it is doing it *to*.
 *
 * The value of the mobile app is not that it is a second place to read status:
 * it drives the desktop app on the visitor's own machine. Someone deciding
 * whether to install it needs that stated, or the store badges read as a
 * companion viewer. The `/download` page hero already promises "remote control
 * from any browser"; this is the same promise for the phone, named explicitly.
 *
 * The activity sentence leads because it is the concrete benefit; the
 * mechanism follows as the reason it is possible.
 */
const MOBILE_APPS_DESCRIPTION = `Monitor your agents, review activity, and manage your workspaces from your phone. ${REMOTE_CONTROL_LABEL} drives the desktop app running on your own machine.`;

/**
 * Mobile app store links for brands that declare `web.mobileApps` in their
 * brand pack. The caller gates rendering on that field, so at least one
 * store URL is always present.
 *
 * Thin adapter over the shared `MobileAppPromo`: this file only maps brand
 * config onto badge links and keeps the `mobile-apps-section` test id stable.
 * It stays a server component — `MobileAppPromo` has no `'use client'`
 * directive on purpose.
 */
export function MobileAppsSection({
  brandDisplayName,
  mobileApps,
  heading,
  description = MOBILE_APPS_DESCRIPTION,
}: MobileAppsSectionProps): JSX.Element | null {
  return (
    <MobileAppPromo
      data-testid="mobile-apps-section"
      brandDisplayName={brandDisplayName}
      links={mobileStoreLinksFor(mobileApps)}
      activation={{ kind: 'anchor' }}
      variant="section"
      heading={heading}
      description={description}
    />
  );
}
