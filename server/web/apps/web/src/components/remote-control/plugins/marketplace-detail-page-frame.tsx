import type { JSX, ReactNode } from 'react';
import { REMOTE_CONTROL_MARKETPLACE_HEADING } from './marketplace-detail-breadcrumbs';

export function RemoteControlMarketplaceDetailPageFrame({
  banner,
  headingAs = 'h1',
  children,
}: {
  banner?: ReactNode;
  headingAs?: 'h1' | 'p';
  children: ReactNode;
}): JSX.Element {
  const Heading = headingAs;
  return (
    <main
      className="mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8"
      data-testid="remote-control-plugin-detail-page"
    >
      <div className="mx-auto w-full max-w-3xl">
        <Heading
          data-testid="remote-control-marketplace-detail-heading"
          className="sr-only"
        >
          {REMOTE_CONTROL_MARKETPLACE_HEADING}
        </Heading>
        {banner ? (
          <div
            className="pb-6"
            data-testid="remote-control-marketplace-detail-banner"
          >
            {banner}
          </div>
        ) : null}
        {children}
      </div>
    </main>
  );
}
