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

/**
 * Public chrome (header + site footer) for the hosted marketing surface.
 *
 * Split out of `unstoppable-code-landing.tsx` deliberately: every marketing
 * route outside the homepage renders only this chrome, and importing it from
 * the 2,600-line landing client module dragged the entire homepage chunk into
 * /download, /invite/[code] and the 2FA panel.
 *
 * Brand-owned destinations (corporate links, socials, the legacy site origin)
 * come from `brand.web.marketing`, never from constants baked in here.
 */

import { LOGIN_URL, DOWNLOAD_URL } from '@/lib/marketing-links';
export { LOGIN_URL, DOWNLOAD_URL } from '@/lib/marketing-links';

/** DOM id the hamburger points at with `aria-controls`. */
const MOBILE_MENU_ID = 'mobile-navigation-menu';

/** Focusable controls inside the phone menu. */
const MOBILE_MENU_FOCUSABLE_SELECTOR = 'a[href], button:not([disabled])';

/**
 * Mirror of the stylesheet breakpoint where the menu button stops being
 * rendered and the header's centre links take over.
 */
const DESKTOP_MEDIA_QUERY = '(min-width: 1025px)';

/**
 * How long the phone menu stays mounted after it closes, for its fade out;
 * the stylesheet's `uc-menu-out` runs for as long.
 */
const MOBILE_MENU_CLOSE_MS = 160;

/**
 * Visible name of the hosting product, read from the injected brand runtime.
 *
 * The hosted web app serves multiple branded hostnames, so no user-visible
 * product name may be a literal in shared chrome (CLAUDE.md, "Branding /
 * Whitelabeling"). With no brand context (a stray render outside
 * `<BrandProvider>`) this degrades to a brand-neutral noun rather than falling
 * back to one brand's name.
 */
export function useHostProductName(): string {
  return useBrandOptional()?.web.title ?? 'this workspace';
}

/**
 * Login path used by the header's account action.
 *
 * `LOGIN_URL` sends a marketing visitor to the app after authentication, which
 * is right on a marketing route and WRONG inside the `(auth)` group: the
 * desktop app opens `/login?callbackURL=%2Fdesktop-auth%3F...`, and since the
 * auth layout renders this chrome, one click on the header account action used
 * to overwrite that query and drop the user on the default web route with
 * desktop pairing abandoned. Same for `/two-factor` and invite-accept callbacks.
 *
 * So on an auth route an existing `callbackURL` is carried through unchanged.
 * It is re-encoded, not concatenated, and is not sanitized here on purpose --
 * `/login` still runs it through `sanitizeCallbackURL`, which stays the single
 * validation point.
 *
 * Outside the auth group the current query is left alone: a marketing page's
 * own `?callbackURL=` is not a login intent and must not be promoted into one.
 */
export function resolveLoginHref(
  pathname: string | null,
  search: string,
): string {
  if (pathname === null || !isAuthRoute(pathname)) return LOGIN_URL;
  const callbackURL = new URLSearchParams(search).get('callbackURL');
  if (callbackURL === null || callbackURL === '') return LOGIN_URL;
  return `/login?callbackURL=${encodeURIComponent(callbackURL)}`;
}

/** Route group whose pages carry a sign-in intent worth preserving. */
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

/** A footer link, optionally named for Datadog RUM click attribution. */
type FooterLink = BrandWebMarketingLink & { ddActionName?: string };

interface FooterLinkGroup {
  heading: string;
  links: readonly FooterLink[];
}

/**
 * Footer columns, legal links and copyright holder for the active brand,
 * straight from `brand.web.marketing` (Daniil, 2026-12-02): the columns are
 * `footerLinkGroups` as written (Product, Company and Socials for
 * `unstoppable-code`) and the bottom row's legal links are
 * `footerUtilityLinks`. Nothing is appended or relabelled here, so the brand
 * data is the one place the footer's wording lives.
 *
 * `copyrightHolder` is brand-owned too: no company name is hard-coded in this
 * file. Brands without a marketing surface fall back to their display name, and
 * a missing brand context renders no copyright line at all rather than a
 * literal.
 */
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

/**
 * "Are we past hydration?" as an external store with exactly one transition.
 *
 * The header reads `window.location.search` only after hydration, so the
 * server tree and the hydration pass match exactly and React re-renders with
 * the real query immediately after. `useSyncExternalStore` rather than an
 * effect because `react-hooks/set-state-in-effect` forbids the effect form.
 */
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

/** The footer's mark: the solid U with its ray at 56%, like the header's. */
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

/**
 * The site footer (Daniil, 2026-12-02): the mark, then the brand's columns on
 * the landing grid, and a bottom row with the copyright and the legal links.
 * On phones the legal links are a fourth column, Legal, and the bottom row is
 * the copyright alone.
 * It paints `--uc-footer-surface` when a page sets one (the home page's
 * closing gradient), and the page surface otherwise.
 */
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
          {/* On phones the legal links are a column here, not a wrapped
              row under the copyright (Daniil, 2026-12-03); the sheet shows
              one of the two. */}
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
        {copyrightHolder !== null && (
          // Just "© Holder" (Daniil, 2026-12-02): no "Copyright", no year,
          // no "All rights reserved". The holder keeps its own "Inc.".
          <p>{`© ${copyrightHolder}`}</p>
        )}
        <nav aria-label="Legal" className={styles.footerLegal}>
          {legalLinks.map((link) => (
            <FooterAnchor key={link.label} link={link} />
          ))}
        </nav>
      </div>
    </footer>
  );
}

/**
 * Hides everything outside the open phone menu from assistive technology and
 * pointer input by marking `inert`.
 *
 * The live set is the dialog *and* the hamburger, because the hamburger doubles
 * as the menu's close control and sits in the header bar above the dialog
 * rather than inside it. That placement is the shipped visual design (a 65px
 * sticky bar with the panel dropped beneath it), so the boundary is drawn
 * around both nodes instead of relocating the button into the dialog.
 *
 * Walking up from each live node and inerting the siblings it does not contain
 * covers the branches *inside* the header too -- the logo, the centre links,
 * and the header actions -- which a header-level walk left pointer-interactive
 * behind the overlay.
 *
 * Returns the undo function; only elements this call marked are cleared, so a
 * pre-existing `inert` elsewhere on the page survives.
 */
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

/**
 * Whether a selector match is actually reachable by Tab right now.
 *
 * The focus cycle's wrap boundary is "first" and "last", so a matched-but-
 * unfocusable node at either end silently breaks the trap and lets focus escape
 * the dialog. `checkVisibility` covers whatever the stylesheet hides at this
 * breakpoint; jsdom implements neither it nor layout (`offsetParent` is
 * hard-coded to `null` there), so its absence means "assume visible".
 */
function isTabbable(element: HTMLElement): boolean {
  if (typeof element.checkVisibility !== 'function') return true;
  return element.checkVisibility();
}

/** One of the header's centre links, resolved for the current page. */
interface HeaderNavLink {
  readonly label: string;
  readonly href: string;
  /** Another site: opens in a new tab. */
  readonly external: boolean;
  /** The page that's open, marked with `aria-current="page"`. */
  readonly current: boolean;
  /** Test ids and Datadog action names, per placement. */
  readonly testIds?: { readonly header: string; readonly menu: string };
  readonly ddActionNames?: { readonly header: string; readonly menu: string };
}

/**
 * The header's centre links (Daniil, 2026-12-02): Changelog, Connectors,
 * GitHub and Domains, in that order. The primary navigation's Products and
 * Use cases menus are gone with this header; GitHub, which was an icon among
 * the right-hand actions, is one of these links now.
 */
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
      // Unconditional: the Marketplace is public for every brand, so the link
      // depends on neither billing nor the copy corpus.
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

/**
 * A header link: `next/link` on this site, a plain anchor that opens a new tab
 * for another one.
 */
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
  /** Drawn after the label: the phone menu's mark for another site. */
  trailing?: ReactNode;
  onClick?: () => void;
  onFocus?: (event: React.FocusEvent<HTMLAnchorElement>) => void;
  onBlur?: () => void;
  onPointerEnter?: (event: React.PointerEvent<HTMLAnchorElement>) => void;
}): JSX.Element {
  const shared = {
    'aria-current': link.current ? ('page' as const) : undefined,
    className,
    // The dev spacing guide reads a menu link by its text line, without the
    // row's padding, so the space between two links shows.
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

/**
 * The centre links, absolutely centred in the header whatever the widths of
 * the logo and the actions (Daniil, 2026-12-02).
 *
 * One hover background is shared by the links and moves from link to link
 * (Daniil, 2026-12-02: "snappy hover bg movement when changing hover between
 * links"). On the first link hovered it appears in place, fading in rather
 * than flying in from wherever it last was; between links it slides and
 * resizes on a strong ease-out in 150ms; leaving the row fades it out where
 * it is. Keyboard focus moves it too. Mouse only: a tap would leave it stuck.
 * Reduced motion keeps the fade and drops the slide (the stylesheet). It is
 * placed through custom properties on the element itself, so moving it never
 * re-renders the header.
 */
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
      // Place it without the slide, then let the style flush fade it in.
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

/**
 * `autoActivateSignups` is REQUIRED and has no default.
 *
 * It used to default to `true` "for test ergonomics" while the component
 * stayed exported. The three request-facing wrappers
 * (`UnstoppableMarketingShell`, `UnstoppableCodeLanding`,
 * `UnstoppableProductPage`) make it required, so the compile-time guarantee
 * held only because those three happened to be the sole consumers — the next
 * direct import would silently reopen the phantom-trial hole they were
 * introduced to close. Tests pass the value explicitly instead.
 *
 * `pendingSession` keeps its default: it is a viewer-state refinement, not a
 * capability gate, and getting it wrong labels a CTA rather than pointing it at
 * a route that 404s.
 *
 * The logo is the solid lockup in the header's ink (`mark="solid"`), one SVG
 * whose every fill is `currentColor`, so it paints correctly in either theme
 * before any JavaScript runs and nothing swaps after hydration.
 */
export function LandingHeader({
  pendingSession = false,
  signedIn = false,
  autoActivateSignups,
  currentPage,
  logoOnly = false,
}: {
  pendingSession?: boolean;
  /**
   * Viewer already has a non-guest account session. `/` is now the public
   * homepage for EVERYONE, signed in or not, so without this the header tells
   * a signed-in member to log in on the one page they can still reach while
   * authenticated. Flips the secondary action to a link into the app instead.
   * Resolved server-side (`MarketingChromeFlags.signedIn`); defaults to false
   * so a caller that never resolves a session renders the anonymous chrome.
   */
  signedIn?: boolean;
  autoActivateSignups: boolean;
  /** Marks the header link for the public section being rendered. */
  currentPage?: 'marketplace';
  /**
   * The login screen's header: the logo alone, no links and no actions
   * (Daniil, 2026-12-02).
   */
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
  // Read from `window.location` rather than `useSearchParams()`: that hook
  // forces a Suspense boundary (or a client-render bail-out) onto every
  // statically prerendered marketing route that renders this header. The read
  // is gated on hydration so the server tree and the hydration pass match, and
  // `pathname` re-renders the header on client navigation.
  const search =
    hydrated && typeof window !== 'undefined' ? window.location.search : '';
  const loginHref = pendingSession
    ? '/pending'
    : resolveLoginHref(pathname, search);
  const showDownloadCta = (autoActivateSignups || signedIn) && !pendingSession;
  // A signed-in member needs a way INTO the app, not a second login. Pending
  // still wins: that viewer has a session but no app to open yet.
  const showOpenApp = signedIn && !pendingSession;
  // The header offers Log in, to the login screen, instead of Sign up
  // (Daniil, 2026-12-02); Download is the way in for someone new.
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
  // The menu fades out before it leaves the page: closed, it stays mounted
  // (and out of reach) for `MOBILE_MENU_CLOSE_MS`.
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
  // The sticky header draws its bottom divider only once content has scrolled
  // beneath it, so the hero's top stays seamless at rest.
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const update = (): void => setScrolled(window.scrollY > 0);
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, []);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);

  /**
   * Modal-dialog behavior for the phone menu: focus moves into the menu on
   * open, Tab/Shift+Tab cycle through the menu's reachable controls plus the
   * hamburger (which is the close control), Escape closes, everything outside
   * those two nodes -- including the rest of the header -- is inert, body
   * scroll is locked, and focus returns to the hamburger on close.
   */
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

    // A tap or click open leaves the first link unpainted; see `focusMenuRow`.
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
    // Hiding the root's overflow removes a classic scrollbar, and Chrome does
    // not honour `scrollbar-gutter` on the viewport in that state, so the
    // page would widen and shift. Measure the scrollbar first and pad the
    // body by exactly that much while the menu is open.
    const scrollbarWidth =
      window.innerWidth - document.documentElement.clientWidth;
    const previousOverflow = document.documentElement.style.overflow;
    const previousPaddingRight = document.body.style.paddingRight;
    document.documentElement.style.overflow = 'hidden';
    if (scrollbarWidth > 0) {
      document.body.style.paddingRight = `${scrollbarWidth}px`;
    }
    const releaseInert = markBackgroundInert([menuRef.current, trigger]);

    // The hamburger is `display: none` above the breakpoint, so an open menu
    // that survives a resize would strand the scroll lock and the inert page
    // with no visible close control.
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

  /*
   * The phone menu is plain navigation markup, deliberately NOT `role="menu"` /
   * `role="menuitem"`. An ARIA menu commits to an Arrow/Home/End keyboard
   * contract; these are Tab-navigated links, so the roles announced a widget
   * whose keyboard behavior does not exist. It lists the same links as the
   * header's centre row, which it replaces at 1024px and under.
   */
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
          {/* On a phone the header's Download steps aside and this same link
              is the one action, in the ghost button, with no fill: the
              page's blue stays with Download (Daniil, 2026-12-03). */}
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
          {/* The header's white Download opens the download page, every
              build in one place (Daniil, 2026-12-02); the hero's button is
              the one that downloads. */}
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
            {/* Two lines (Lucide's equal; Daniil, 2026-12-03: "2 lines
                hamburger, not 3") that cross into the close mark as the menu
                opens (the stylesheet, by aria-expanded). */}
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
          {/* The header's two actions, full width at the menu's foot with
              the main one on top: the header's own Log in steps aside while
              the menu is open. `multiline` is the button's 44px touch
              height. */}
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
