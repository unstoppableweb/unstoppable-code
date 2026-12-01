import { CONNECTORS_LABEL, CONNECTORS_URL } from '@/lib/marketing-links';
import type { JSX } from 'react';
import Link from 'next/link';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { BrandLogo } from '@/components/canopy-logo';
import { SiteHeaderMenu } from '@/components/site-header-menu';
import { ThemeToggle } from '@/components/theme-toggle';
import { CHAT_PAGE, SIGN_IN_LABEL } from '@/lib/account-api-contracts';

/**
 * Landing → login links must carry a callbackURL: the proxy bounces
 * callback-less /login requests that still hold a (possibly stale) session
 * cookie back to `/`, which would make these CTAs silently no-op for any
 * visitor with an expired session.
 *
 * The callback targets /pending so a fresh sign-up lands on the early-access
 * confirmation; /pending sends ACTIVE accounts into the app at `/chat`.
 */
export const LOGIN_HREF = '/login?callbackURL=%2Fpending';

/** Public desktop download page — always reachable, linked from the header. */
export const DOWNLOAD_PAGE_HREF = '/download';

/**
 * Public connector library, rendered on the app's shared Marketplace core.
 * Always reachable, so the link is unconditional like Download.
 */
export const MARKETPLACE_PAGE_HREF = CONNECTORS_URL;

/**
 * Shared top chrome for the public site: brand logo + name, theme toggle, a
 * Download link, and a sign-in link. Reused by the landing, the legal pages,
 * and the download page so they share the same header without duplicating
 * markup.
 *
 * `pendingSession` is set by the session-aware public surfaces (the landing and
 * the `/download` page) for PENDING visitors; it flips the sign-in link to the
 * request status route. The static legal pages never know about a session, so
 * it defaults to false there.
 */
export function SiteHeader({
  brand,
  pendingSession = false,
  signedIn = false,
  currentPage,
}: {
  brand: WebBrandRuntime;
  pendingSession?: boolean;
  signedIn?: boolean;
  /** Marks the nav link for the public section being rendered, if any. */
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
      : SIGN_IN_LABEL;

  // Below `sm` the nav collapses into a hamburger-opened full-screen menu
  // (`SiteHeaderMenu`) — the standard mobile marketing-site pattern — because
  // the mono-face brand name plus the text nav links cannot share one row on
  // phone widths without wrapping mid-word. From `sm` up the header renders
  // its original single row of text links. The theme toggle lives only in
  // the desktop nav; mobile follows the system theme default. `truncate` +
  // `min-w-0` ellipsize extreme brand names instead of wrapping them.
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
