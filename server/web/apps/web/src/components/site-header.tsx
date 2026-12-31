import { CONNECTORS_LABEL, CONNECTORS_URL } from '@/lib/marketing-links';
import type { JSX } from 'react';
import Link from 'next/link';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { BrandLogo } from '@/components/canopy-logo';
import { SiteHeaderMenu } from '@/components/site-header-menu';
import { ThemeToggle } from '@/components/theme-toggle';
import { CHAT_PAGE, LOG_IN_LABEL } from '@/lib/account-api-contracts';

export const LOGIN_HREF = '/login?callbackURL=%2Fpending';

export const DOWNLOAD_PAGE_HREF = '/download';

export const MARKETPLACE_PAGE_HREF = CONNECTORS_URL;

export function SiteHeader({
  brand,
  pendingSession = false,
  signedIn = false,
  currentPage,
}: {
  brand: WebBrandRuntime;
  pendingSession?: boolean;
  signedIn?: boolean;
  currentPage?: 'marketplace';
}): JSX.Element {
  const productName = brand.web.title || brand.displayName;
  const accountHref = pendingSession
    ? '/pending'
    : signedIn
      ? CHAT_PAGE
      : LOGIN_HREF;
  const accountLabel = pendingSession
    ? 'Request status'
    : signedIn
      ? 'Open app'
      : LOG_IN_LABEL;

  return (
    <header className="mx-auto flex w-full max-w-6xl items-center justify-between gap-2 px-4 py-5 sm:px-6 lg:px-8">
      <Link href="/" className="flex min-w-0 items-center gap-2.5">
        <BrandLogo
          brand={brand}
          size={32}
          className="fg-accent"
          aria-label={`${brand.displayName} logo`}
        />
        <span
          className="truncate font-mono text-lg font-semibold fg-accent"
          title={productName}
        >
          {productName}
        </span>
      </Link>
      <nav className="hidden items-center gap-2 sm:flex">
        <ThemeToggle />
        <Link
          href={MARKETPLACE_PAGE_HREF}
          data-testid="site-header-marketplace-link"
          aria-current={currentPage === 'marketplace' ? 'page' : undefined}
          className={`rounded-md px-4 py-2 text-s font-medium whitespace-nowrap transition-colors hover:bg-secondary ${
            currentPage === 'marketplace'
              ? 'bg-secondary fg-primary'
              : 'fg-primary'
          }`}
        >
          {CONNECTORS_LABEL}
        </Link>
        <Link
          href={DOWNLOAD_PAGE_HREF}
          data-dd-action-name="Open download page"
          className="rounded-md px-4 py-2 text-s font-medium whitespace-nowrap fg-primary transition-colors hover:bg-secondary"
        >
          Download
        </Link>
        <Link
          href={accountHref}
          className="rounded-md border px-4 py-2 text-s font-medium whitespace-nowrap fg-primary transition-colors hover:bg-secondary"
        >
          {accountLabel}
        </Link>
      </nav>
      <SiteHeaderMenu
        brand={brand}
        marketplaceHref={MARKETPLACE_PAGE_HREF}
        marketplaceCurrent={currentPage === 'marketplace'}
        downloadHref={DOWNLOAD_PAGE_HREF}
        signInHref={accountHref}
        signInLabel={accountLabel}
      />
    </header>
  );
}
