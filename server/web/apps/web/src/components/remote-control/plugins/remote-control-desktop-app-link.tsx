import type { JSX } from 'react';
import Link from 'next/link';
import { SHARE_CTA_PRIMARY_CLASS } from '@/components/share/share-cta-styles';
import { DESKTOP_APP_FALLBACK_WEB_PATH } from '@/lib/smart-links/registry';

/**
 * A shared detail's primary when Install is not possible here (a phone, or a
 * type the desktop cannot open from a link): where to get the desktop app.
 */
export function RemoteControlDesktopAppLink(): JSX.Element {
  return (
    <Link
      href={DESKTOP_APP_FALLBACK_WEB_PATH}
      data-testid="remote-control-detail-get-desktop-app"
      data-dd-action-name="Get the desktop app"
      className={SHARE_CTA_PRIMARY_CLASS}
    >
      Get the desktop app
    </Link>
  );
}
