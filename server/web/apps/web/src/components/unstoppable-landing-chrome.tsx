'use client';

import { buttonClassName, ControlButton } from '@canopy/ui-shared/components';

import {
  CHANGELOG_URL,
  CONNECTORS_LABEL,
  CONNECTORS_URL,
} from '@/lib/marketing-links';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ArrowUpRight, Equal } from 'lucide-react';
import { focusMenuRow } from '@canopy/ui-shared/lib';
import type { BrandWebMarketingLink } from '@canopy/protocol/brand';
import { UnstoppableBrandLockup } from '@/components/unstoppable-full-logo';
import { useBrandOptional } from '@/components/brand-provider';
import {
  hasMarketingSurface,
  sourceRepositoryFor,
} from '@/lib/marketing-surface';
import { CHAT_PAGE, LOG_IN_LABEL } from '@/lib/account-api-contracts';
import styles from './unstoppable-code-landing.module.css';

import { LOGIN_URL, DOWNLOAD_URL } from '@/lib/marketing-links';
export { LOGIN_URL, DOWNLOAD_URL } from '@/lib/marketing-links';

const MOBILE_MENU_ID = 'mobile-navigation-menu';

const MOBILE_MENU_FOCUSABLE_SELECTOR = 'a[href], button:not([disabled])';

const DESKTOP_MEDIA_QUERY = '(min-width: 1025px)';

const MOBILE_MENU_CLOSE_MS = 160;

export function useHostProductName(): string {
  return useBrandOptional()?.web.title ?? 'this workspace';
}

export function resolveLoginHref(
  pathname: string | null,
  search: string,
): string {
  if (pathname === null || !isAuthRoute(pathname)) return LOGIN_URL;
  const callbackURL = new URLSearchParams(search).get('callbackURL');
  if (callbackURL === null || callbackURL === '') return LOGIN_URL;
  return `/login?callbackURL=${encodeURIComponent(callbackURL)}`;
}

const AUTH_ROUTES: readonly string[] = [
  '/login',
  '/two-factor',
  '/auth-complete',
];

function isAuthRoute(pathname: string): boolean {
  return AUTH_ROUTES.some(
    (route) => pathname === route || pathname.startsWith(`${route}/`),
  );
}

type FooterLink = BrandWebMarketingLink & { ddActionName?: string };

interface FooterLinkGroup {
  heading: string;
  links: readonly FooterLink[];
}

function useFooterContent(): {
  groups: readonly FooterLinkGroup[];
  legalLinks: readonly FooterLink[];
  copyrightHolder: string | null;
} {
  const brand = useBrandOptional();
  if (brand === null) {
    return { groups: [], legalLinks: [], copyrightHolder: null };
  }
  if (!hasMarketingSurface(brand)) {
    return {
      groups: [],
      legalLinks: [],
      copyrightHolder: brand.displayName,
    };
  }
  const { copyrightHolder, footerLinkGroups, footerUtilityLinks } =
    brand.web.marketing;
  const sourceRepository = sourceRepositoryFor(brand);
  return {
    groups: footerLinkGroups
      .filter((group) => group.links.length > 0)
      .map((group) => ({
        heading: group.heading,
        links: group.links.map((link) =>
          sourceRepository !== null && link.href === sourceRepository.url
            ? { ...link, ddActionName: 'Open source repository (footer)' }
            : link,
        ),
      })),
    legalLinks: footerUtilityLinks,
    copyrightHolder,
  };
}

function subscribeToHydration(): () => void {
  return (): void => {};
}

function getHydratedSnapshot(): boolean {
  return true;
}

function getHydratedServerSnapshot(): boolean {
  return false;
}

function FooterAnchor({ link }: { link: FooterLink }): JSX.Element {
  const isExternal = /^(?:https?:|mailto:)/.test(link.href);
  if (!isExternal)
    return (
      <Link
        prefetch={false}
        href={link.href}
        data-dd-action-name={link.ddActionName}
      >
        {link.label}
      </Link>
    );
  const opensNewTab = link.href.startsWith('http');
  return (
    <a
      data-dd-action-name={link.ddActionName}
      href={link.href}
      rel={opensNewTab ? 'noopener noreferrer' : undefined}
      target={opensNewTab ? '_blank' : undefined}
    >
      {link.label}
    </a>
  );
}

function FooterLogoMark(): JSX.Element {
  return (
    <svg aria-hidden fill="none" viewBox="0 0 24 24">
      <path
        d="M23 2.34473V9.93093L1 18.8965L23 2.34473Z"
        fill="currentColor"
        fillOpacity="0.56"
      />
      <path
        d="M18.875 2V15.1034C18.875 18.9122 15.7968 22 12 22C8.20315 22 5.125 18.9122 5.125 15.1034V9.58621L9.25 7.31035V15.1034C9.25 15.7436 9.50351 16.3576 9.95477 16.8103C10.406 17.2629 11.0181 17.5172 11.6562 17.5172C12.2944 17.5172 12.9065 17.2629 13.3577 16.8103C13.809 16.3576 14.0625 15.7436 14.0625 15.1034V4.65517L18.875 2Z"
        fill="currentColor"
      />
    </svg>
  );
}

export function LandingFooter(): JSX.Element {
  const { groups, legalLinks, copyrightHolder } = useFooterContent();
  const productName = useHostProductName();
  return (
    <footer className={styles.landingFooter}>
      <div className={styles.footerTop}>
        <Link
          prefetch={false}
          aria-label={`${productName} home page`}
          className={styles.footerMark}
          href="/"
        >
          <FooterLogoMark />
        </Link>
        <nav aria-label="Footer navigation" className={styles.footerNav}>
          {groups.map((group) => (
            <section className={styles.footerGroup} key={group.heading}>
              <h2>{group.heading}</h2>
              <ul>
                {group.links.map((link) => (
                  <li key={`${group.heading}-${link.label}`}>
                    <FooterAnchor link={link} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {legalLinks.length > 0 && (
            <section
              className={`${styles.footerGroup} ${styles.footerLegalGroup}`}
            >
              <h2>Legal</h2>
              <ul>
                {legalLinks.map((link) => (
                  <li key={`legal-${link.label}`}>
                    <FooterAnchor link={link} />
                  </li>
                ))}
              </ul>
            </section>
          )}
        </nav>
      </div>
      <div className={styles.footerBottom}>
        {copyrightHolder !== null && <p>{`© ${copyrightHolder}`}</p>}
        <nav aria-label="Legal" className={styles.footerLegal}>
          {legalLinks.map((link) => (
            <FooterAnchor key={link.label} link={link} />
          ))}
        </nav>
      </div>
    </footer>
  );
}

function markBackgroundInert(
  liveNodes: readonly (HTMLElement | null)[],
): () => void {
  const live: HTMLElement[] = [];
  for (const node of liveNodes) if (node !== null) live.push(node);
  const marked: HTMLElement[] = [];
  const staysLive = (candidate: HTMLElement): boolean =>
    live.some((node) => candidate === node || candidate.contains(node));
  for (const start of live) {
    let node: HTMLElement = start;
    while (node !== document.body) {
      const parent = node.parentElement;
      if (parent === null) break;
      for (const sibling of Array.from(parent.children)) {
        if (!(sibling instanceof HTMLElement)) continue;
        if (staysLive(sibling)) continue;
        if (sibling.hasAttribute('inert')) continue;
        sibling.setAttribute('inert', '');
        marked.push(sibling);
      }
      node = parent;
    }
  }
  return (): void => {
    for (const element of marked) element.removeAttribute('inert');
  };
}

function isTabbable(element: HTMLElement): boolean {
  if (typeof element.checkVisibility !== 'function') return true;
  return element.checkVisibility();
}

interface HeaderNavLink {
  readonly label: string;
  readonly href: string;
  readonly external: boolean;
  readonly current: boolean;
  readonly testIds?: { readonly header: string; readonly menu: string };
  readonly ddActionNames?: { readonly header: string; readonly menu: string };
}

function useHeaderNavLinks(
  pathname: string | null,
  currentPage: 'marketplace' | undefined,
): HeaderNavLink[] {
  const brand = useBrandOptional();
  const legacySiteOrigin =
    brand !== null && hasMarketingSurface(brand)
      ? brand.web.marketing.legacySiteOrigin
      : null;
  const sourceRepository = sourceRepositoryFor(brand);
  const links: HeaderNavLink[] = [
    {
      label: 'Changelog',
      href: CHANGELOG_URL,
      external: false,
      current: pathname === CHANGELOG_URL,
    },
    {
      label: CONNECTORS_LABEL,
      href: CONNECTORS_URL,
      external: false,
      current: currentPage === 'marketplace' || pathname === CONNECTORS_URL,
      testIds: {
        header: 'landing-marketplace-link',
        menu: 'landing-menu-marketplace-link',
      },
    },
  ];
  if (sourceRepository !== null) {
    links.push({
      label: 'GitHub',
      href: sourceRepository.url,
      external: true,
      current: false,
      testIds: {
        header: 'landing-source-link',
        menu: 'landing-menu-source-link',
      },
      ddActionNames: {
        header: 'Open source repository (header)',
        menu: 'Open source repository (mobile menu)',
      },
    });
  }
  if (legacySiteOrigin !== null) {
    links.push({
      label: 'Domains',
      href: `${legacySiteOrigin}/search`,
      external: true,
      current: false,
    });
  }
  return links;
}

function HeaderNavAnchor({
  link,
  placement,
  className,
  onClick,
  onFocus,
  onBlur,
  onPointerEnter,
  trailing,
}: {
  link: HeaderNavLink;
  placement: 'header' | 'menu';
  className?: string;
  trailing?: ReactNode;
  onClick?: () => void;
  onFocus?: (event: React.FocusEvent<HTMLAnchorElement>) => void;
  onBlur?: () => void;
  onPointerEnter?: (event: React.PointerEvent<HTMLAnchorElement>) => void;
}): JSX.Element {
  const shared = {
    'aria-current': link.current ? ('page' as const) : undefined,
    className,
    'data-landing-guide-block': placement === 'menu' ? '' : undefined,
    'data-dd-action-name': link.ddActionNames?.[placement],
    'data-testid': link.testIds?.[placement],
    onBlur,
    onClick,
    onFocus,
    onPointerEnter,
  };
  if (link.external) {
    return (
      <a {...shared} href={link.href} rel="noopener noreferrer" target="_blank">
        {link.label}
        {trailing}
      </a>
    );
  }
  return (
    <Link {...shared} prefetch={false} href={link.href}>
      {link.label}
      {trailing}
    </Link>
  );
}

function HeaderNavLinks({
  links,
}: {
  links: readonly HeaderNavLink[];
}): JSX.Element {
  const highlightRef = useRef<HTMLSpanElement>(null);
  const shownRef = useRef(false);

  const moveTo = (link: HTMLElement): void => {
    const highlight = highlightRef.current;
    if (highlight === null) return;
    if (!shownRef.current) {
      highlight.setAttribute('data-instant', '');
      highlight.style.setProperty('--hl-x', `${link.offsetLeft}px`);
      highlight.style.setProperty('--hl-w', `${link.offsetWidth}px`);
      void highlight.offsetWidth;
      highlight.removeAttribute('data-instant');
      highlight.setAttribute('data-shown', '');
      shownRef.current = true;
      return;
    }
    highlight.style.setProperty('--hl-x', `${link.offsetLeft}px`);
    highlight.style.setProperty('--hl-w', `${link.offsetWidth}px`);
  };

  const hide = (): void => {
    highlightRef.current?.removeAttribute('data-shown');
    shownRef.current = false;
  };

  return (
    <nav
      aria-label="Primary navigation"
      className={styles.headerLinks}
      onPointerLeave={hide}
    >
      <span
        aria-hidden="true"
        className={styles.headerLinkHighlight}
        ref={highlightRef}
      />
      {links.map((link) => (
        <HeaderNavAnchor
          key={link.label}
          className={styles.headerLink}
          link={link}
          placement="header"
          onBlur={hide}
          onFocus={(event) => {
            if (event.currentTarget.matches(':focus-visible'))
              moveTo(event.currentTarget);
          }}
          onPointerEnter={(event) => {
            if (event.pointerType === 'mouse') moveTo(event.currentTarget);
          }}
        />
      ))}
    </nav>
  );
}

export function LandingHeader({
  pendingSession = false,
  signedIn = false,
  autoActivateSignups,
  currentPage,
  logoOnly = false,
}: {
  pendingSession?: boolean;
  signedIn?: boolean;
  autoActivateSignups: boolean;
  currentPage?: 'marketplace';
  logoOnly?: boolean;
}): JSX.Element {
  const productName = useHostProductName();
  const pathname = usePathname();
  const navLinks = useHeaderNavLinks(pathname, currentPage);
  const hydrated = useSyncExternalStore(
    subscribeToHydration,
    getHydratedSnapshot,
    getHydratedServerSnapshot,
  );
  const search =
    hydrated && typeof window !== 'undefined' ? window.location.search : '';
  const loginHref = pendingSession
    ? '/pending'
    : resolveLoginHref(pathname, search);
  const showDownloadCta = (autoActivateSignups || signedIn) && !pendingSession;
  const showOpenApp = signedIn && !pendingSession;
  const secondaryHref = showOpenApp
    ? CHAT_PAGE
    : pendingSession
      ? '/pending'
      : loginHref;
  const secondaryLabel = showOpenApp
    ? 'Open app'
    : pendingSession
      ? 'Request status'
      : LOG_IN_LABEL;
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuClosing, setMenuClosing] = useState(false);
  const closeTimerRef = useRef<number | null>(null);
  const stopClosing = useCallback((): void => {
    if (closeTimerRef.current === null) return;
    window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
  }, []);
  const openMenu = useCallback((): void => {
    stopClosing();
    setMenuClosing(false);
    setMenuOpen(true);
  }, [stopClosing]);
  const closeMenu = useCallback((): void => {
    stopClosing();
    setMenuOpen(false);
    setMenuClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setMenuClosing(false);
    }, MOBILE_MENU_CLOSE_MS);
  }, [stopClosing]);
  useEffect(() => stopClosing, [stopClosing]);
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const update = (): void => setScrolled(window.scrollY > 0);
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, []);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const trigger = menuTriggerRef.current;

    function menuTabbables(): HTMLElement[] {
      const menu = menuRef.current;
      if (menu === null) return [];
      return Array.from(
        menu.querySelectorAll<HTMLElement>(MOBILE_MENU_FOCUSABLE_SELECTOR),
      ).filter(isTabbable);
    }

    function focusCycle(): HTMLElement[] {
      const inMenu = menuTabbables();
      return trigger === null ? inMenu : [trigger, ...inMenu];
    }

    const firstTabbable = menuTabbables()[0];
    if (firstTabbable) focusMenuRow(firstTabbable);

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        closeMenu();
        return;
      }
      if (event.key !== 'Tab') return;
      const cycle = focusCycle();
      const first = cycle[0];
      const last = cycle[cycle.length - 1];
      if (first === undefined || last === undefined) return;
      const active = document.activeElement;
      const index = active instanceof HTMLElement ? cycle.indexOf(active) : -1;
      if (index === -1) {
        event.preventDefault();
        first.focus();
        return;
      }
      if (event.shiftKey) {
        if (index === 0) {
          event.preventDefault();
          last.focus();
        }
        return;
      }
      if (index === cycle.length - 1) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener('keydown', handleKeyDown);
    const scrollbarWidth =
      window.innerWidth - document.documentElement.clientWidth;
    const previousOverflow = document.documentElement.style.overflow;
    const previousPaddingRight = document.body.style.paddingRight;
    document.documentElement.style.overflow = 'hidden';
    if (scrollbarWidth > 0) {
      document.body.style.paddingRight = `${scrollbarWidth}px`;
    }
    const releaseInert = markBackgroundInert([menuRef.current, trigger]);

    const desktopQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia(DESKTOP_MEDIA_QUERY)
        : null;
    function handleBreakpointChange(event: MediaQueryListEvent): void {
      if (event.matches) closeMenu();
    }
    desktopQuery?.addEventListener('change', handleBreakpointChange);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      desktopQuery?.removeEventListener('change', handleBreakpointChange);
      document.documentElement.style.overflow = previousOverflow;
      document.body.style.paddingRight = previousPaddingRight;
      releaseInert();
      trigger?.focus();
    };
  }, [menuOpen, closeMenu]);

  if (logoOnly) {
    return (
      <header
        className={styles.header}
        data-scrolled={scrolled ? 'true' : 'false'}
      >
        <div className={styles.headerInner}>
          <Link
            prefetch={false}
            href="/"
            aria-label={`${productName} home page`}
          >
            <UnstoppableBrandLockup className={styles.brandLogo} mark="solid" />
          </Link>
        </div>
      </header>
    );
  }
  return (
    <header
      className={styles.header}
      data-menu-open={menuOpen || menuClosing ? 'true' : undefined}
      data-menu-closing={menuClosing && !menuOpen ? 'true' : undefined}
      data-scrolled={scrolled ? 'true' : 'false'}
    >
      <div className={styles.headerInner}>
        <Link
          prefetch={false}
          className={styles.brandLink}
          href="/"
          aria-label={`${productName} home page`}
        >
          <UnstoppableBrandLockup className={styles.brandLogo} mark="solid" />
        </Link>
        <HeaderNavLinks links={navLinks} />
        <div className={styles.headerActions}>
          <Link
            prefetch={false}
            className={buttonClassName({
              variant: 'outline',
              size: 'sm',
              className: styles.headerSignUp,
            })}
            href={secondaryHref}
          >
            {secondaryLabel}
          </Link>
          <Link
            prefetch={false}
            className={buttonClassName({
              variant: 'ghost',
              size: 'sm',
              className: styles.headerSignUpPhone,
            })}
            href={secondaryHref}
          >
            {secondaryLabel}
          </Link>
          <Link
            prefetch={false}
            className={buttonClassName({
              variant: 'inverse',
              size: 'sm',
              className: styles.headerDownloadLink,
            })}
            href={showDownloadCta ? DOWNLOAD_URL : loginHref}
            data-dd-action-name={
              showDownloadCta ? 'Open download page' : undefined
            }
          >
            {showDownloadCta ? 'Download' : 'Request access'}
          </Link>
          <ControlButton
            presentation="marketing-nav-menu"
            aria-controls={MOBILE_MENU_ID}
            aria-expanded={menuOpen}
            aria-label={menuOpen ? 'Close menu' : 'Open menu'}
            data-testid="landing-menu-button"
            onClick={menuOpen ? closeMenu : openMenu}
            ref={menuTriggerRef}
            type="button"
          >
            <span className={styles.menuGlyph} aria-hidden="true">
              <Equal />
            </span>
          </ControlButton>
        </div>
      </div>
      {(menuOpen || menuClosing) && (
        <div
          aria-hidden={menuOpen ? undefined : true}
          aria-label="Menu"
          aria-modal="true"
          className={styles.mobileMenu}
          data-landing-guide-overlay=""
          data-state={menuOpen ? 'open' : 'closing'}
          data-testid="landing-mobile-menu"
          id={MOBILE_MENU_ID}
          ref={menuRef}
          role="dialog"
        >
          <nav aria-label="Mobile navigation">
            {navLinks.map((link) => (
              <HeaderNavAnchor
                key={link.label}
                link={link}
                placement="menu"
                onClick={closeMenu}
                trailing={link.external ? <ArrowUpRight aria-hidden /> : null}
              />
            ))}
          </nav>
          <div className={styles.mobileMenuActions}>
            <Link
              prefetch={false}
              className={buttonClassName({
                variant: 'primary',
                size: 'lg',
                multiline: true,
              })}
              href={showDownloadCta ? DOWNLOAD_URL : loginHref}
              onClick={closeMenu}
              data-dd-action-name={
                showDownloadCta ? 'Open download page (mobile menu)' : undefined
              }
            >
              {showDownloadCta ? 'Download' : 'Request access'}
            </Link>
            <Link
              prefetch={false}
              className={buttonClassName({
                variant: 'secondary',
                size: 'lg',
                multiline: true,
              })}
              href={secondaryHref}
              onClick={closeMenu}
            >
              {secondaryLabel}
            </Link>
          </div>
        </div>
      )}
    </header>
  );
}
