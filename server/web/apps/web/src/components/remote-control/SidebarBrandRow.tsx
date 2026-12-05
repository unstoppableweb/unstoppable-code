'use client';

import type { JSX, MouseEvent } from 'react';
import Link from 'next/link';
import type { ClientBrandRuntime } from '@/components/brand-provider';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { BrandLogo } from '@/components/canopy-logo';
import { UnstoppableBrandLockup } from '@/components/unstoppable-full-logo';
import { parseChatRoutePathname } from '@/lib/chat-route';
import { hasMarketingSurface } from '@/lib/marketing-surface';

/**
 * The brand row at the top of the app sidebar. It points at `/chat` — the
 * signed-in landing — rather than at `/`, which is now unconditionally the
 * public marketing homepage. Every signed-in route renders this rail, since
 * none of them has a site TopNav to carry the logo.
 *
 * A brand with a marketing surface shows the homepage navbar lockup (mark and
 * wordmark), so the rail and the public header carry the same logo. The gate
 * is `hasMarketingSurface`, the same coupling `LandingHeader` already makes
 * between that capability and the Unstoppable artwork; exposing a
 * brand-generic wordmark on `WebBrandAssets` is the follow-up. Every other
 * brand keeps the brand-pack mark and `web.title`.
 */
export interface SidebarBrandRowProps {
  readonly brand: ClientBrandRuntime;
}

/**
 * From a chat's own `/chat/<chatId>` URL (REG-3030), go to New Task by history
 * entry rather than a Next navigation: both URLs render the same chat shell,
 * which follows the URL, while a navigation between the two page segments
 * would remount it and reload every open chat. Modified clicks (new tab, new
 * window) stay with the browser.
 */
function openNewTaskInPlace(event: MouseEvent<HTMLAnchorElement>): void {
  if (
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    parseChatRoutePathname(window.location.pathname)?.kind !== 'chat'
  ) {
    return;
  }
  event.preventDefault();
  window.history.pushState(null, '', CHAT_PAGE);
}

export function SidebarBrandRow({ brand }: SidebarBrandRowProps): JSX.Element {
  return (
    <Link
      href={CHAT_PAGE}
      onClick={openNewTaskInPlace}
      data-testid="remote-control-sidebar-brand"
      className="flex min-w-0 items-center gap-2 rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-line-accent"
    >
      {hasMarketingSurface(brand) ? (
        // The lockup carries the row's one accessible name, as `BrandLogo`
        // does below, so no title text repeats it.
        <UnstoppableBrandLockup
          role="img"
          aria-label={`${brand.displayName} logo`}
          className="block h-6 w-34.75 min-w-0 max-w-full fg-primary"
        />
      ) : (
        <>
          <BrandLogo
            brand={brand}
            size={22}
            className="shrink-0 fg-accent"
            aria-label={`${brand.displayName} logo`}
          />
          <span className="truncate font-mono text-m font-semibold fg-accent">
            {brand.web.title || brand.displayName}
          </span>
        </>
      )}
    </Link>
  );
}
