'use client';

import type { JSX, MouseEvent } from 'react';
import Link from 'next/link';
import type { ClientBrandRuntime } from '@/components/brand-provider';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { BrandLogo } from '@/components/canopy-logo';
import { UnstoppableBrandLockup } from '@/components/unstoppable-full-logo';
import { parseChatRoutePathname } from '@/lib/chat-route';
import { hasMarketingSurface } from '@/lib/marketing-surface';

export interface SidebarBrandRowProps {
  readonly brand: ClientBrandRuntime;
}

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
          <span className="truncate font-mono text-m font-medium fg-accent">
            {brand.web.title || brand.displayName}
          </span>
        </>
      )}
    </Link>
  );
}
