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

const DESKTOP_MEDIA_QUERY = '(min-width: 640px)';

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
  marketplaceCurrent?: boolean;
  downloadHref: string;
  signInHref: string;
  signInLabel: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const productName = brand.web.title || brand.displayName;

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
