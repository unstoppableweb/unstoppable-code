import type { JSX } from 'react';
import { RemoteControlMobileAppPromo } from '@canopy/ui-shared/components/RemoteControlMobileAppPromo';
import type { MobileAppStore } from '@canopy/ui-shared/components/StoreBadgeLink';
import { brandText } from '@/lib/brand';
import { useMobileAppPromo } from '@/hooks/useMobileAppPromo';

export function RemoteControlMobileAppsCta(): JSX.Element | null {
  const { links, showPermanent } = useMobileAppPromo();

  const openStore = (_store: MobileAppStore, url: string): void => {
    void window.api.browser.openExternal({ url });
  };

  return (
    <RemoteControlMobileAppPromo
      data-testid="remote-control-mobile-apps-cta"
      brandDisplayName={brandText.appName}
      links={links}
      visible={showPermanent}
      activation={{ kind: 'callback', onActivate: openStore }}
    />
  );
}
