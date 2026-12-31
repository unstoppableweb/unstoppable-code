'use client';

import { marketplaceShareLink } from '@canopy/ui-app/sharing';
import { isMarketplaceShareLinkKind } from '@canopy/protocol/marketplace';

import type { JSX, ReactNode } from 'react';
import type { MarketplaceKindFilter } from '@canopy/ui-shared/lib';
import {
  MarketplaceDetailPageShell,
  type MarketplaceDetailPageHeader,
} from '@canopy/ui-app/capability';
import { MarketplaceBreadcrumbs } from '../marketplace-breadcrumbs';
import { remoteControlMarketplaceBreadcrumbItems } from '../marketplace-detail-breadcrumbs';
import {
  RemoteControlSharedResourceMoreMenu,
  type RemoteControlSharedResourceUnshare,
} from '../remote-control-shared-unshare-action';
import { RemoteControlSharedByYou } from '../remote-control-shared-by-you';
import type { RemoteControlSharedByYouResource } from '../shared-detail-unshare';

export function RemoteControlPublicDetailFrame({
  kind,
  title,
  testId,
  children,
  structuredData,
  unshare,
  sharedByYou,
  header,
  origin,
  itemId,
  copyInBody = false,
}: {
  kind: MarketplaceKindFilter;
  origin?: string;
  itemId?: string;
  copyInBody?: boolean;
  title: string;
  testId: string;
  children: ReactNode;
  structuredData?: ReactNode;
  unshare?: RemoteControlSharedResourceUnshare;
  sharedByYou?: RemoteControlSharedByYouResource;
  header?: MarketplaceDetailPageHeader;
}): JSX.Element {
  const sharingInHeader = kind === 'pipeline';
  const sharing = sharedByYou && (
    <RemoteControlSharedByYou
      resource={{ ...sharedByYou, origin }}
      presentation={sharingInHeader ? 'dialog' : undefined}
    />
  );
  return (
    <main
      className="mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8"
      data-testid={testId}
    >
      {structuredData}
      <MarketplaceDetailPageShell
        title={title}
        breadcrumbs={
          <div className="-ml-1.5 min-w-0">
            <MarketplaceBreadcrumbs
              items={remoteControlMarketplaceBreadcrumbItems(kind, title)}
            />
          </div>
        }
        width="fluid"
        contentOwnsTitle={header === undefined}
        header={header}
        headerActions={
          !copyInBody && isMarketplaceShareLinkKind(kind) ? (
            <>
              <RemoteControlSharedResourceMoreMenu
                name={title}
                unshare={unshare}
                audienceFacts={sharedByYou?.facts}
                origin={origin}
                copy={(() => {
                  const link = marketplaceShareLink(origin, kind, itemId);
                  return link ? { link, access: { audience: 'public' } } : null;
                })()}
              />
              {sharingInHeader && sharing}
            </>
          ) : undefined
        }
      >
        {children}
        {!sharingInHeader && sharing && (
          <div className="pt-8 empty:hidden">{sharing}</div>
        )}
      </MarketplaceDetailPageShell>
    </main>
  );
}
