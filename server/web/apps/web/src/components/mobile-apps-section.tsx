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

const MOBILE_APPS_DESCRIPTION = `Monitor your agents, review activity, and manage your workspaces from your phone. ${REMOTE_CONTROL_LABEL} drives the desktop app running on your own machine.`;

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
