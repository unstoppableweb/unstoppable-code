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

/**
 * The Marketplace frame around a public share detail (CAN-2989): the section
 * label and the Marketplace breadcrumb trail, for guests and accounts alike.
 * The trail is the way back, so there is no separate Back control. The body
 * is the kind's own shared detail component. A signed-in owner whose member
 * verdict allows deleting the account share behind the public link also gets
 * its Unshare, last in the ⋯ menu that leads the page actions. With a
 * `header` (CAN-4266) the frame shows the item's title, description and meta
 * with those actions beside it, and the body declares its Install through
 * `DetailPageActions`.
 */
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
  /** Rich plugin details own their header action slot. */
  copyInBody?: boolean;
  title: string;
  testId: string;
  children: ReactNode;
  structuredData?: ReactNode;
  unshare?: RemoteControlSharedResourceUnshare;
  /** The signed-in owner's audiences (CAN-4842). */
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
      {/* The trail sits inside the shell so it shares the full-width
          column of the public detail body, unlike the narrow scoped details. */}
      <MarketplaceDetailPageShell
        title={title}
        breadcrumbs={
          // The first crumb's padding sits outside the column so its text
          // lines up with the body.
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
