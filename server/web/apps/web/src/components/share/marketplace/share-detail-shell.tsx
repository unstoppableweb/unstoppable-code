'use client';

import { type JSX, type ReactNode } from 'react';
import { MarketplaceDetailPageShell } from '@canopy/ui-app/capability';
import { MarketplaceBreadcrumbs } from '@/components/remote-control/plugins/marketplace-breadcrumbs';

interface ShareDetailShellProps {
  title: string;
  /**
   * Omit for a page with no parent to go back to, such as an unlisted link
   * lander, where a lone crumb would only repeat the title.
   */
  breadcrumbs?: readonly { label: string; href?: string }[];
  headerActions?: ReactNode;
  children: ReactNode;
}

export function ShareDetailShell({
  title,
  breadcrumbs,
  headerActions,
  children,
}: ShareDetailShellProps): JSX.Element {
  return (
    <MarketplaceDetailPageShell
      title={title}
      breadcrumbs={
        breadcrumbs && breadcrumbs.length > 0 ? (
          <MarketplaceBreadcrumbs items={breadcrumbs} />
        ) : undefined
      }
      width="fluid"
      headerActions={headerActions}
      contentOwnsTitle
    >
      {children}
    </MarketplaceDetailPageShell>
  );
}
