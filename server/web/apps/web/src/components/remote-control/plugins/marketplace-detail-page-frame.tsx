import type { JSX, ReactNode } from 'react';
import { REMOTE_CONTROL_MARKETPLACE_HEADING } from './marketplace-detail-breadcrumbs';

/**
 * The page frame of a Portal Customize detail route: the main landmark, a
 * screen-reader page heading, an optional host banner, and the detail content.
 *
 * The heading, banner and content share the shared detail shell's centered
 * 768 px reading column, so the page reads along one left edge, as the
 * desktop's page detail does, instead of a heading at the wide page edge above
 * a narrower, inset body (CAN-3723).
 */
export function RemoteControlMarketplaceDetailPageFrame({
  banner,
  headingAs = 'h1',
  children,
}: {
  /** A notice about the page as a whole, such as the connect banner. */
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
        {/*
          Screen-reader only: the breadcrumb already starts at Customize, so a
          visible page title would name the same place twice.
        */}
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
