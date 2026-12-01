'use client';

import { Surface } from '@canopy/ui-shared/primitives/Surface';

import { CONNECTORS_LABEL } from '@/lib/marketing-links';
import type { JSX } from 'react';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Button, WindowPage } from '@canopy/ui-shared/components';
import { Menu, X } from '@canopy/ui-shared/icons/AppIcons';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { BrandLogo } from '@/components/canopy-logo';

const MENU_ID = 'site-header-menu';

/**
 * Tailwind's `sm` breakpoint. The desktop nav takes over at this width and
 * this whole component is `display: none`, so an open menu must close when
 * the viewport crosses it — otherwise the body scroll-lock would outlive the
 * (now invisible) overlay.
 */
const DESKTOP_MEDIA_QUERY = '(min-width: 640px)';

/**
 * Phone-width menu for the public-site header: a hamburger button that opens
 * a full-screen overlay with the nav links stacked and the sign-in CTA as a
 * full-width button — the standard mobile marketing-site pattern (see
 * Vercel's mobile header) instead of cramming every link onto the top row.
 * Rendered only below `sm`; the desktop header keeps its inline text links.
 *
 * The overlay implements the modal dialog pattern: `role="dialog"` +
 * `aria-modal` + an accessible name, focus moves to the close button on
 * open, Tab/Shift+Tab are trapped inside the overlay, and focus returns to
 * the hamburger on close. It also locks body scroll while open, closes on
 * Escape, closes on every link tap so client-side navigation never strands
 * an open menu, and closes when the viewport crosses the `sm` breakpoint so
 * the scroll-lock cannot outlive the overlay.
 *
 * Route targets arrive as props (computed by the server-rendered
 * `SiteHeader`, the single source of truth for the public-site hrefs) so
 * this client component does not import back into `site-header` and create
 * a module cycle.
 */
export function SiteHeaderMenu({
  brand,
  marketplaceHref,
  marketplaceCurrent = false,
  downloadHref,
  signInHref,
  signInLabel,
}: {
  brand: WebBrandRuntime;
  marketplaceHref: string;
  /** Marks the Connectors link current, mirroring the desktop nav. */
  marketplaceCurrent?: boolean;
  downloadHref: string;
  signInHref: string;
  signInLabel: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const productName = brand.web.title || brand.displayName;

  // The shared window page owns focus (in to Close, kept inside, back to
  // the hamburger) and Escape. This keeps the page from scrolling behind
  // the menu, and closes it when the window widens past the menu's range
  // so the scroll lock cannot outlive it.
  useEffect(() => {
    if (!open) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const desktopQuery = window.matchMedia(DESKTOP_MEDIA_QUERY);
    function handleBreakpointChange(event: MediaQueryListEvent): void {
      if (event.matches) setOpen(false);
    }
    desktopQuery.addEventListener('change', handleBreakpointChange);

    return () => {
      desktopQuery.removeEventListener('change', handleBreakpointChange);
      document.body.style.overflow = previousOverflow;
    };
  }, [open]);

  const close = (): void => setOpen(false);

  return (
    <div className="sm:hidden">
      <Button
        ref={triggerRef}
        variant="ghost"
        size="lg"
        iconOnly
        onClick={() => setOpen(true)}
        aria-expanded={open}
        aria-controls={MENU_ID}
        aria-label="Open menu"
        data-testid="site-header-menu-button"
      >
        <Menu size={20} aria-hidden="true" />
      </Button>
      <WindowPage
        open={open}
        onClose={close}
        id={MENU_ID}
        aria-label="Menu"
        dataTestId="site-header-menu"
        initialFocusRef={closeButtonRef}
        restoreFocusRef={triggerRef}
      >
        <Surface
          variant="pane"
          extent="parent"
          padding="safe-area-top"
          className="flex w-full flex-col"
        >
          <div className="flex items-center justify-between gap-2 px-4 py-5">
            <Link
              href="/"
              onClick={close}
              className="flex min-w-0 items-center gap-2 sm:gap-2.5"
            >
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
            <Button
              ref={closeButtonRef}
              variant="ghost"
              size="lg"
              iconOnly
              onClick={close}
              aria-label="Close menu"
              data-testid="site-header-menu-close"
            >
              <X size={20} aria-hidden="true" />
            </Button>
          </div>
          <nav className="flex flex-1 flex-col px-4 pt-4 pb-8">
            <Link
              href={marketplaceHref}
              data-testid="site-header-menu-marketplace-link"
              aria-current={marketplaceCurrent ? 'page' : undefined}
              onClick={close}
              className={`py-3 text-lg font-medium transition-colors hover:fg-accent ${
                marketplaceCurrent ? 'fg-accent' : 'fg-primary'
              }`}
            >
              {CONNECTORS_LABEL}
            </Link>
            <Link
              href={downloadHref}
              data-dd-action-name="Open download page"
              onClick={close}
              className="py-3 text-lg font-medium fg-primary transition-colors hover:fg-accent"
            >
              Download
            </Link>
            <div className="pt-6">
              <Link
                href={signInHref}
                onClick={close}
                className="flex w-full items-center justify-center rounded-md bg-accent px-4 py-2.5 text-s font-semibold fg-emphasis transition-colors hover:opacity-90"
              >
                {signInLabel}
              </Link>
            </div>
          </nav>
        </Surface>
      </WindowPage>
    </div>
  );
}
